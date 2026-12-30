import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { getSupabase, query } from '@/lib/supabase-client';

export const dynamic = 'force-dynamic';

// Release all matured, unsettled holdings through the single atomic settlement RPC.
export async function POST(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const targetUserId = auth.role === 'admin' && body.userId
      ? String(body.userId)
      : auth.userId;
    if (auth.role !== 'admin' && body.userId && String(body.userId) !== auth.userId) {
      return NextResponse.json({ success: false, message: '只能释放自己的持仓收益' }, { status: 403 });
    }

    const holdings = await query<{ id: string }>(
      `SELECT id
       FROM user_products
       WHERE user_id::text = $1
         AND status = 'holding'
         AND COALESCE(revenue_released, false) = false
         AND (expire_date IS NULL OR expire_date <= NOW())
       ORDER BY purchase_date`,
      [targetUserId],
    );

    const supabase = getSupabase();
    const results: Record<string, unknown>[] = [];
    let released = 0;
    let alreadySettled = 0;

    for (const holding of holdings) {
      const { data, error } = await supabase.rpc('settle_user_product', {
        p_user_product_id: String(holding.id),
        p_settlement_type: 'expiry_release',
      });
      if (error) {
        results.push({ user_product_id: holding.id, success: false, error: error.message });
        continue;
      }
      if (data?.already_settled) alreadySettled += 1;
      else released += 1;
      results.push(data);
    }

    return NextResponse.json({
      success: true,
      message: `已结算 ${released} 个产品，跳过重复结算 ${alreadySettled} 个`,
      data: { released, alreadySettled, results },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '收益释放失败';
    console.error('[release-revenue]', message);
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}

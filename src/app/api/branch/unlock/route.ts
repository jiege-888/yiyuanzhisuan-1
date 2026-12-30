import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { getSupabase, query } from '@/lib/supabase-client';

export const dynamic = 'force-dynamic';

// A branch unlock settles through the same ledger as maturity and sale.
export async function POST(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth || !['admin', 'branch'].includes(auth.role)) {
      return NextResponse.json({ success: false, message: '仅服务网点或管理员可解锁' }, { status: 403 });
    }

    const body = await request.json();
    const ids = Array.isArray(body.userProductIds)
      ? body.userProductIds.map(String).filter(Boolean)
      : [];
    if (ids.length === 0) {
      return NextResponse.json({ success: false, message: '请选择要解锁的产品' }, { status: 400 });
    }

    const placeholders = ids.map((_, index) => `$${index + 2}`).join(',');
    const rows = await query<any>(
      `SELECT up.id, up.user_id, u.branch_id
       FROM user_products up
       JOIN users u ON u.id::text = up.user_id::text
       WHERE up.id::text IN (${placeholders})`,
      [auth.userId, ...ids],
    );
    if (rows.length !== ids.length) {
      return NextResponse.json({ success: false, message: '部分持仓不存在' }, { status: 404 });
    }
    if (auth.role === 'branch') {
      const denied = rows.find((row) => String(row.branch_id || '') !== auth.userId);
      if (denied) {
        return NextResponse.json({ success: false, message: '只能解锁本网点会员的持仓' }, { status: 403 });
      }
    }

    const supabase = getSupabase();
    const results: Record<string, unknown>[] = [];
    let settled = 0;
    let alreadySettled = 0;
    for (const row of rows) {
      const { data, error } = await supabase.rpc('settle_user_product', {
        p_user_product_id: String(row.id),
        p_settlement_type: 'branch_unlock',
      });
      if (error) {
        results.push({ user_product_id: row.id, success: false, error: error.message });
        continue;
      }
      if (data?.already_settled) alreadySettled += 1;
      else settled += 1;
      results.push(data);
    }

    return NextResponse.json({
      success: true,
      message: `本次统一结算 ${settled} 个产品，跳过重复结算 ${alreadySettled} 个`,
      data: { total: ids.length, settled, alreadySettled, results },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '解锁失败';
    console.error('[branch/unlock]', message);
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}

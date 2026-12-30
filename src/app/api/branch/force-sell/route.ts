import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { getSupabase, query, queryOne } from '@/lib/supabase-client';

// Branch proxy sale uses the same idempotent settlement function as member sale.
export async function POST(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth || !['admin', 'branch'].includes(auth.role)) {
      return NextResponse.json({ error: '仅服务网点或管理员可代卖' }, { status: 403 });
    }

    const body = await request.json();
    const ids = Array.isArray(body.userProductIds)
      ? body.userProductIds.map(String).filter(Boolean)
      : [];
    if (ids.length === 0) {
      return NextResponse.json({ error: '缺少持仓ID' }, { status: 400 });
    }
    if (auth.role === 'branch' && body.branchId && String(body.branchId) !== auth.userId) {
      return NextResponse.json({ error: '不能操作其他网点的会员' }, { status: 403 });
    }

    const client = getSupabase();
    const results: Record<string, unknown>[] = [];
    let soldCount = 0;

    for (const userProductId of ids) {
      try {
        const holding = await queryOne<any>(
          `SELECT up.*, u.branch_id, u.username
           FROM user_products up
           JOIN users u ON u.id::text = up.user_id::text
           WHERE up.id::text = $1`,
          [userProductId],
        );
        if (!holding) throw new Error('持仓不存在');
        if (auth.role === 'branch' && String(holding.branch_id || '') !== auth.userId) {
          throw new Error('该会员不属于当前网点');
        }
        if (String(holding.status) !== 'holding') {
          throw new Error(`当前状态不允许代卖: ${holding.status}`);
        }

        const { data: settlement, error: settlementError } = await client.rpc(
          'settle_user_product',
          {
            p_user_product_id: userProductId,
            p_settlement_type: 'branch_proxy_sale',
          },
        );
        if (settlementError) throw settlementError;

        await query(
          "UPDATE user_products SET status = 'pending_sell', updated_at = NOW() WHERE id::text = $1",
          [userProductId],
        );
        await query(
          `UPDATE products
           SET status = 'pending_match', previous_holder_id = $1, updated_at = NOW()
           WHERE id::text = $2`,
          [String(holding.user_id), String(holding.product_id)],
        );
        soldCount += 1;
        results.push({ user_product_id: userProductId, success: true, settlement });
      } catch (error) {
        results.push({
          user_product_id: userProductId,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return NextResponse.json({
      success: true,
      message: `已提交 ${soldCount} 个产品的代卖申请，统一账本不会重复分配`,
      soldCount,
      data: { results },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '代卖失败';
    console.error('[branch/force-sell]', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

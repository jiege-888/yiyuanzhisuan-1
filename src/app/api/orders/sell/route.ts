import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { getSupabase, query, queryOne } from '@/lib/supabase-client';

// Submit a sale request. Reward allocation is handled exactly once by settle_user_product.
export async function POST(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth) return NextResponse.json({ error: '未登录' }, { status: 401 });

    const body = await request.json();
    const userProductId = String(body.userProductId || '');
    if (!userProductId) {
      return NextResponse.json({ error: '缺少持仓ID' }, { status: 400 });
    }

    const userId = auth.userId;
    const userProduct = await queryOne<any>(
      'SELECT * FROM user_products WHERE id::text = $1 AND user_id::text = $2',
      [userProductId, userId],
    );
    if (!userProduct) {
      return NextResponse.json({ error: '持仓不存在' }, { status: 404 });
    }
    if (userProduct.status !== 'holding') {
      return NextResponse.json({ error: '产品状态不允许出售' }, { status: 400 });
    }

    const expireAt = userProduct.expire_date ? new Date(userProduct.expire_date).getTime() : 0;
    if (!userProduct.revenue_released && expireAt > Date.now()) {
      return NextResponse.json(
        { error: '持仓尚未到期，暂不能申请出售', code: 'HOLD_TIME_LOCK' },
        { status: 400 },
      );
    }

    const product = await queryOne<any>(
      'SELECT * FROM products WHERE id::text = $1',
      [String(userProduct.product_id)],
    );
    const holder = await queryOne<any>(
      'SELECT provider_id FROM users WHERE id::text = $1',
      [userId],
    );

    const supabase = getSupabase();
    const { data: settlement, error: settlementError } = await supabase.rpc(
      'settle_user_product',
      {
        p_user_product_id: userProductId,
        p_settlement_type: 'member_sale',
      },
    );
    if (settlementError) throw settlementError;

    const orderRows = await query<any>(
      `INSERT INTO orders
       (id, user_id, user_product_id, product_id, order_type, amount, status, review_note, created_at)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'sell', $4, 'pending', $5, NOW())
       RETURNING *`,
      [
        userId,
        userProductId,
        String(userProduct.product_id),
        Number(userProduct.purchase_price),
        `出售产品: ${product?.name || '未知产品'}，Token值¥${Number(userProduct.purchase_price).toLocaleString()}待匹配`,
      ],
    );

    await query(
      "UPDATE user_products SET status = 'pending_sell', updated_at = NOW() WHERE id::text = $1",
      [userProductId],
    );
    await query(
      `UPDATE products
       SET status = 'pending_match', previous_holder_id = $1, updated_at = NOW()
       WHERE id::text = $2`,
      [userId, String(userProduct.product_id)],
    );

    if (holder?.provider_id) {
      await supabase.from('notifications').insert({
        receiver_id: holder.provider_id,
        receiver_role: 'provider',
        type: 'sell_request',
        title: '会员卖出申请',
        content: `会员申请卖出产品 ${product?.name || ''}，Token值¥${Number(userProduct.purchase_price).toLocaleString()}`,
        is_read: false,
      });
    }

    return NextResponse.json({
      success: true,
      data: {
        order: orderRows[0] || null,
        settlement,
        message: settlement?.already_settled
          ? '卖出申请已提交，收益此前已结算，本次未重复分配'
          : '卖出申请已提交，收益已通过统一账本结算',
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '卖出申请失败';
    console.error('[orders/sell]', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { getSupabase, query, queryOne } from '@/lib/supabase-client';

// Provider review of a member-to-member transfer.
// The seller's holding is settled once; the buyer's new holding is settled later.
export async function POST(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth || !['provider', 'admin'].includes(auth.role)) {
      return NextResponse.json({ error: '仅服务商或管理员可审核流转' }, { status: 403 });
    }

    const body = await request.json();
    const transferId = String(body.transferId || '');
    const action = String(body.action || '');
    if (!transferId || !['approve', 'reject'].includes(action)) {
      return NextResponse.json({ error: '参数错误' }, { status: 400 });
    }

    const client = getSupabase();
    const transfer = await queryOne<any>(
      'SELECT * FROM product_transfers WHERE id::text = $1',
      [transferId],
    );
    if (!transfer) return NextResponse.json({ error: '流转记录不存在' }, { status: 404 });

    const sellerHolding = await queryOne<any>(
      `SELECT * FROM user_products
       WHERE product_id::text = $1
         AND user_id::text = $2
         AND status = 'transferring'
       ORDER BY created_at DESC
       LIMIT 1`,
      [String(transfer.product_id), String(transfer.from_user_id)],
    );

    if (action === 'reject') {
      const now = new Date().toISOString();
      await query(
        "UPDATE product_transfers SET status = 'rejected', updated_at = NOW() WHERE id::text = $1",
        [transferId],
      );
      if (sellerHolding) {
        await query(
          "UPDATE user_products SET status = 'holding', updated_at = NOW() WHERE id::text = $1",
          [String(sellerHolding.id)],
        );
      }
      await query(
        "UPDATE products SET status = 'sold', updated_at = NOW() WHERE id::text = $1",
        [String(transfer.product_id)],
      );
      return NextResponse.json({ success: true, message: '流转已拒绝，持仓已恢复', reviewedAt: now });
    }

    if (!['seller_confirmed', 'buyer_confirmed', 'awaiting_payment'].includes(String(transfer.status))) {
      return NextResponse.json({ error: '当前流转状态不允许审核通过' }, { status: 400 });
    }
    if (!sellerHolding) {
      return NextResponse.json({ error: '卖家的原持仓记录不存在' }, { status: 404 });
    }
    if (!transfer.to_user_id) {
      return NextResponse.json({ error: '流转买家不存在' }, { status: 400 });
    }

    const product = await queryOne<any>(
      'SELECT * FROM products WHERE id::text = $1',
      [String(transfer.product_id)],
    );
    if (!product) return NextResponse.json({ error: '产品不存在' }, { status: 404 });

    const { data: settlement, error: settlementError } = await client.rpc(
      'settle_user_product',
      {
        p_user_product_id: String(sellerHolding.id),
        p_settlement_type: 'member_transfer_sale',
      },
    );
    if (settlementError) throw settlementError;

    const transferPrice = Number(transfer.transfer_price) || Number(product.price) || 0;
    const period = Number(product.period) || 0;
    const expectedProfit = Math.round(transferPrice * Number(product.profit_rate || 0)) / 100;
    const marketFee = Math.round(transferPrice * Number(product.market_rate || 0)) / 100;
    const now = new Date();
    const expireAt = new Date(now.getTime() + period * 24 * 60 * 60 * 1000);

    await query(
      "UPDATE product_transfers SET status = 'completed', updated_at = NOW() WHERE id::text = $1",
      [transferId],
    );
    await query(
      "UPDATE user_products SET status = 'transferred', updated_at = NOW() WHERE id::text = $1",
      [String(sellerHolding.id)],
    );

    const createdRows = await query<any>(
      `INSERT INTO user_products
       (id, user_id, product_id, purchase_price, purchase_date, expire_date,
        expected_profit, market_fee, status, seller_id, transfer_type, created_at, updated_at)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, 'holding', $8, 'member_transfer', NOW(), NOW())
       RETURNING *`,
      [
        String(transfer.to_user_id),
        String(transfer.product_id),
        transferPrice,
        now.toISOString(),
        expireAt.toISOString(),
        expectedProfit,
        marketFee,
        String(transfer.from_user_id),
      ],
    );

    await query(
      "UPDATE products SET status = 'sold', updated_at = NOW() WHERE id::text = $1",
      [String(transfer.product_id)],
    );

    const seller = await queryOne<any>(
      'SELECT id, username, unique_id, phone FROM users WHERE id::text = $1',
      [String(transfer.from_user_id)],
    );
    const buyer = await queryOne<any>(
      'SELECT id, username, unique_id, phone FROM users WHERE id::text = $1',
      [String(transfer.to_user_id)],
    );

    await client.from('product_flow_records').insert({
      product_id: String(transfer.product_id),
      product_code: product.code || '',
      product_name: product.name || '',
      product_price: transferPrice,
      period,
      profit_rate: Number(product.profit_rate) || 0,
      expected_profit: expectedProfit,
      flow_type: 'member_transfer',
      seller_id: String(transfer.from_user_id),
      seller_name: seller?.username || '',
      seller_unique_id: seller?.unique_id || '',
      seller_phone: seller?.phone || '',
      buyer_id: String(transfer.to_user_id),
      buyer_name: buyer?.username || '',
      buyer_unique_id: buyer?.unique_id || '',
      buyer_phone: buyer?.phone || '',
      seller_profit: settlement?.member_share || 0,
      provider_id: String(product.provider_id || auth.userId),
    });

    return NextResponse.json({
      success: true,
      message: '流转审核通过，产品持有人已变更；卖家收益仅结算一次',
      data: {
        transferId,
        userProduct: createdRows[0],
        settlement,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '流转审核失败';
    console.error('[products/transfer/review]', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

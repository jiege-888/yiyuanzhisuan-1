import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { getSupabase } from '@/lib/supabase-client';

// Confirm that the seller received the offline Token-value payment.
// Reward allocation happened at sale submission and must not be repeated here.
export async function POST(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth) return NextResponse.json({ error: '未登录' }, { status: 401 });

    const body = await request.json();
    const orderId = String(body.orderId || '');
    if (!orderId) return NextResponse.json({ error: '缺少订单ID' }, { status: 400 });

    const client = getSupabase();
    const { data: order, error: orderError } = await client
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .maybeSingle();
    if (orderError) throw orderError;
    if (!order) return NextResponse.json({ error: '订单不存在' }, { status: 404 });
    if (String(order.user_id) !== auth.userId) {
      return NextResponse.json({ error: '只能确认自己的卖单' }, { status: 403 });
    }
    if (order.order_type !== 'sell') {
      return NextResponse.json({ error: '非卖出订单' }, { status: 400 });
    }
    if (order.status !== 'awaiting_payment') {
      return NextResponse.json({ error: '订单状态不允许确认' }, { status: 400 });
    }

    const { data: settlement } = await client
      .from('settlement_records')
      .select('*')
      .eq('user_product_id', order.user_product_id)
      .maybeSingle();
    if (!settlement) {
      return NextResponse.json(
        { error: '该持仓尚未完成统一结算，请先刷新或重新提交卖出申请' },
        { status: 409 },
      );
    }

    const now = new Date().toISOString();
    const { error: orderUpdateError } = await client
      .from('orders')
      .update({ status: 'completed', reviewed_at: now, updated_at: now })
      .eq('id', orderId)
      .eq('status', 'awaiting_payment');
    if (orderUpdateError) throw orderUpdateError;

    const { error: holdingUpdateError } = await client
      .from('user_products')
      .update({
        status: 'sold',
        sell_price: order.amount,
        sell_date: now,
        updated_at: now,
      })
      .eq('id', order.user_product_id)
      .eq('user_id', auth.userId);
    if (holdingUpdateError) throw holdingUpdateError;

    return NextResponse.json({
      success: true,
      message: '线下收款已确认，Token值随产品完成流转；收益未重复记账',
      data: {
        settlementId: settlement.id,
        settlementTotal: settlement.total_distributed,
        tokenValue: order.amount,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '确认失败';
    console.error('[member/confirm-sell]', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

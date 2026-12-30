import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { getSupabase, query } from '@/lib/pg-client';

// Atomic ENERGY transfer: 5% fee becomes the sender's points, receiver gets 95%.
export async function POST(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth) return NextResponse.json({ success: false, error: '未登录' }, { status: 401 });

    const body = await request.json();
    const toUserId = String(body.toUserId || '');
    const amount = Number(body.amount);
    if (!toUserId || !Number.isFinite(amount)) {
      return NextResponse.json({ success: false, error: '缺少必要参数' }, { status: 400 });
    }
    if (body.fromUserId && String(body.fromUserId) !== auth.userId) {
      return NextResponse.json({ success: false, error: '只能操作自己的智算金' }, { status: 403 });
    }

    const idempotencyKey = String(body.idempotencyKey || body.requestId || crypto.randomUUID());
    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('ledger_transfer_energy', {
      p_from_user_id: auth.userId,
      p_to_user_id: toUserId,
      p_amount: amount,
      p_actor_user_id: auth.userId,
      p_idempotency_key: idempotencyKey,
      p_note: String(body.note || ''),
    });
    if (error) throw error;

    return NextResponse.json({
      success: true,
      message: data?.already_processed
        ? '该转账请求已处理，本次未重复扣款'
        : `成功转账 ${amount} 智算金，手续费已转为积分`,
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '转账失败';
    console.error('[balance/transfer]', message);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth) return NextResponse.json({ success: false, error: '未登录' }, { status: 401 });

    const { searchParams } = new URL(request.url);
    const keyword = (searchParams.get('keyword') || '').trim();
    if (!keyword) return NextResponse.json({ success: true, data: [] });

    const users = await query<any>(
      `SELECT id, username, role, energy_value, unique_id, phone, real_name
       FROM users
       WHERE is_active = true
         AND id::text <> $1
         AND (username ILIKE $2 OR phone ILIKE $2 OR unique_id ILIKE $2 OR real_name ILIKE $2)
       ORDER BY username
       LIMIT 20`,
      [auth.userId, `%${keyword}%`],
    );

    return NextResponse.json({
      success: true,
      data: users.map((user: any) => ({
        id: user.id,
        username: user.username,
        role: user.role,
        energyValue: Number(user.energy_value) || 0,
        uniqueId: user.unique_id,
        realName: user.real_name,
        phone: user.phone ? String(user.phone).replace(/(\d{3})\d{4}(\d{4})/, '$1****$2') : '',
      })),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '查询失败';
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { getSupabase, query, queryOne } from '@/lib/pg-client';

export async function GET(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth) return NextResponse.json({ success: false, error: '未登录' }, { status: 401 });

    const records = await query<any>(
      `SELECT er.*, p.username AS provider_name, p.phone AS provider_phone
       FROM energy_recharge_records er
       LEFT JOIN users p ON p.id::text = er.provider_id::text
       WHERE er.member_id::text = $1
       ORDER BY er.created_at DESC
       LIMIT 100`,
      [auth.userId],
    );
    return NextResponse.json({
      success: true,
      data: records.map((record: any) => ({
        ...record,
        amount: Number(record.amount) || 0,
        provider: {
          username: record.provider_name,
          phone: record.provider_phone,
        },
      })),
    });
  } catch (error) {
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : '查询充值记录失败',
    }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = authenticateRequest(request);
    if (!auth) return NextResponse.json({ success: false, error: '未登录' }, { status: 401 });

    const body = await request.json();
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount < 50) {
      return NextResponse.json({ success: false, error: '最低充值金额为50' }, { status: 400 });
    }

    const user = await queryOne<any>(
      'SELECT id, username, provider_id FROM users WHERE id::text = $1',
      [auth.userId],
    );
    if (!user?.provider_id) {
      return NextResponse.json({ success: false, error: '当前账号未绑定服务商' }, { status: 400 });
    }
    const provider = await queryOne<any>(
      'SELECT id, username, phone FROM users WHERE id::text = $1',
      [String(user.provider_id)],
    );
    if (!provider) {
      return NextResponse.json({ success: false, error: '绑定的服务商不存在' }, { status: 400 });
    }

    const supabase = getSupabase();
    const { data: created, error } = await supabase
      .from('energy_recharge_records')
      .insert({
        provider_id: String(provider.id),
        member_id: auth.userId,
        amount,
        status: 'pending',
        note: String(body.note || ''),
      })
      .select()
      .single();
    if (error) throw error;

    await supabase.from('notifications').insert({
      receiver_id: String(provider.id),
      receiver_role: 'provider',
      sender_id: auth.userId,
      sender_name: user.username,
      type: 'energy_transfer',
      title: '会员智算金充值申请',
      content: `会员 ${user.username} 申请充值 ${amount} 智算金`,
      amount,
      related_id: created.id,
      is_read: false,
    });

    return NextResponse.json({
      success: true,
      message: `申请已提交，请联系服务商 ${provider.username} 线下付款`,
      data: created,
    });
  } catch (error) {
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : '提交充值申请失败',
    }, { status: 500 });
  }
}

import { supabase } from '@/lib/supabaseClient';

export async function broadcastStatusUpdated(affectedUserIds?: string[]) {
  await supabase?.channel('status-sync').send({
    type: 'broadcast',
    event: 'status_updated',
    payload: affectedUserIds?.length ? { affectedUserIds } : {},
  });
}

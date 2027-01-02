export const regular_conversation = "NOT EXISTS (SELECT 1 FROM side_chats sc WHERE sc.scope_id=c.id)";

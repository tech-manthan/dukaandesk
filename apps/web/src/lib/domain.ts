// Small domain types and pure helpers shared by several pages (kept out of route files so
// route code-splitting stays clean and tests can import them without the router).

export interface Ticket { id: string; number: string; subject: string; description: string | null; priority: 'low' | 'normal' | 'high' | 'urgent'; status: string; contact_id: string | null; assignee_id: string | null; owner_id: string | null; created_at: string; resolved_at: string | null }
export const PRIORITY_TONE = { low: 'gray', normal: 'teal', high: 'amber', urgent: 'red' } as const

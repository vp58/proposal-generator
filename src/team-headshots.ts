// Team headshots for the proposal Team section, keyed by slug. The page matches a team member by full name,
// so the agent only needs to set the name. Add entries as { name, jpg_b64 } with a base64 JPEG (for example a
// 480 px square photo). Anyone without an entry gets initials.
export const TEAM_HEADSHOTS: Record<string, { name: string; jpg_b64: string }> = {};

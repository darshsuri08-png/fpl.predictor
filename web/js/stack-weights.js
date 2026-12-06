// Trained on 2023/24-2025/26 (52,000 player-gameweeks), tested on 2026/27 (see research.js).
// How much of a player's prediction is removed when he is being sold as heavily as anyone that week
// (signal = -1); a milder sell-off removes proportionally less. By position: GKP, DEF, MID, FWD.
export const STACK_WEIGHTS = { txOut: { 1: 0.46, 2: 0.77, 3: 0.27, 4: 0.2 } };

# src/envelope/exit.ts

- ExitCode · type · L23-L23 — type ExitCode = (typeof EXIT)[keyof typeof EXIT];
- SideEffects · type · L25-L25 — type SideEffects = 'none' | 'complete' | 'partial' | 'unknown';
- sideEffectsForExit · function · L27-L35 — function sideEffectsForExit(code: ExitCode): SideEffects
- retryableForExit · function · L37-L39 — function retryableForExit(code: ExitCode): boolean

# src/cli/color.ts

- forceColorDecision · function · L9-L18 — function forceColorDecision(): boolean | undefined
- shouldColorStream · function · L20-L45 — function shouldColorStream( stream: NodeJS.WritableStream, opts?: { json?: boolean; forceColor?: boolean }, ): boolean
- levelForLine · function · L47-L90 — function levelForLine(line: string): 'error' | 'warn' | 'ok' | 'debug' | 'info'
- colorizeStatusPrefix · function · L93-L101 — function colorizeStatusPrefix(line: string, token: string, color: string): string
- colorizeLogLine · function · L103-L132 — function colorizeLogLine(line: string, enableColor: boolean): string
- hintLine · function · L134-L144 — function hintLine( line: string, stream: NodeJS.WritableStream, opts?: { json?: boolean }, ): string
- warnLine · function · L146-L152 — function warnLine(line: string, stream: NodeJS.WritableStream, json = false): string
- colorizeStatusLine · function · L154-L170 — function colorizeStatusLine( line: string, stream: NodeJS.WritableStream, json: boolean, ): string

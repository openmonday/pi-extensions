/**
 * SGR mouse protocol parser (shared).
 *
 * Consolidates single-packet parsing from feature/_util.ts and batch parsing from renderer/mouse/packets.ts.
 */

/** SGR mouse protocol packet (`code;col;row` + `M`/`m` terminator). */
export type SgrMousePacket = {
	code: number;
	col: number;
	row: number;
	final: "M" | "m";
};

/** Parse a single complete SGR mouse packet (the entire string must be one packet). */
export function parseSgrMousePacket(data: string): SgrMousePacket | null {
	const match = data.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/);
	if (!match) return null;
	return {
		code: Number(match[1]),
		col: Number(match[2]),
		row: Number(match[3]),
		final: match[4] as "M" | "m",
	};
}

/**
 * Parse an entire terminal input chunk as a sequence of SGR mouse packets; data must consist
 * strictly of consecutive SGR packets (returns null if mixed with other bytes so normal input handling runs).
 */
export function parseSgrMousePackets(data: string): SgrMousePacket[] | null {
	const pattern = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
	const packets: SgrMousePacket[] = [];
	let offset = 0;

	for (const match of data.matchAll(pattern)) {
		if (match.index !== offset) return null;
		offset = match.index + match[0].length;
		packets.push({
			code: Number(match[1]),
			col: Number(match[2]),
			row: Number(match[3]),
			final: match[4] as "M" | "m",
		});
	}

	return packets.length > 0 && offset === data.length ? packets : null;
}

/** Whether the packet is a left-button press (ignoring modifiers; bit 32 indicates motion). */
export function isSgrLeftPress(packet: SgrMousePacket): boolean {
	const baseButton = mouseBaseButton(packet.code);
	return packet.final === "M" && baseButton === 0 && (packet.code & 32) === 0;
}

/** Whether the packet is a left-button release. */
export function isSgrLeftRelease(packet: SgrMousePacket): boolean {
	const baseButton = mouseBaseButton(packet.code);
	return packet.final === "m" && baseButton === 0 && (packet.code & 32) === 0;
}

/** Pointer motion with no button held (DECSET 1003 code 35). Left-drag (32, text selection) is not hover. */
export function isSgrIdleMotion(packet: SgrMousePacket): boolean {
	return packet.final === "M" && (packet.code & 32) !== 0 && mouseBaseButton(packet.code) === 3;
}

/** Strip modifier bits (4/8/16/32: shift/meta/ctrl/motion) to obtain the base button code. */
export function mouseBaseButton(code: number): number {
	return code & ~(4 | 8 | 16 | 32);
}

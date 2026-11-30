import { truncateToWidth, type Component } from "@earendil-works/pi-tui";

export interface QuietChild {
	label: string;
	quietMs: number;
	quiet: boolean;
}

export const QUIET_WIDGET_KEY = "schematic-spawn-quiet";

function duration(ms: number): string {
	const minutes = Math.floor(ms / 60000);
	return minutes > 0 ? `${minutes}m` : `${Math.floor(ms / 1000)}s`;
}

export function summarizeQuiet(children: QuietChild[], total: number): string | undefined {
	const quiet = children.filter((child) => child.quiet);
	if (quiet.length === 0) {
		return undefined;
	}
	const longest = quiet.reduce((a, b) => (a.quietMs > b.quietMs ? a : b));
	const more = quiet.length > 1 ? ` +${quiet.length - 1}` : "";
	return `◐ ${quiet.length} of ${total} children quiet · ${longest.label} ${duration(longest.quietMs)}${more} · /spawn-status for details`;
}

/**
 * A one-line widget that fits the render width. A string[] widget wraps at the real width, so the
 * summary is handed over as a component that truncates instead.
 */
export function createQuietWidget(text: string): Component {
	return {
		render: (width: number) => [truncateToWidth(text, Math.max(1, width), "…")],
		invalidate: () => undefined,
	};
}

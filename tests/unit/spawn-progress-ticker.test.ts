import { afterEach, expect, test, vi } from "vitest";
import { createProgressTicker } from "../../spawn/progress-ticker.js";

afterEach(() => {
	vi.useRealTimers();
});

test("one timer for many subscribers, stops when empty", () => {
	vi.useFakeTimers();
	const t = createProgressTicker(1000);
	const a = vi.fn(),
		b = vi.fn();
	const ua = t.subscribe(a),
		ub = t.subscribe(b);
	vi.advanceTimersByTime(2000);
	expect(a).toHaveBeenCalledTimes(2);
	expect(b).toHaveBeenCalledTimes(2);
	expect(vi.getTimerCount()).toBe(1);
	ua();
	ub();
	expect(vi.getTimerCount()).toBe(0);
});

test("a throwing subscriber does not stop others", () => {
	vi.useFakeTimers();
	const t = createProgressTicker(1000);
	const ok = vi.fn();
	t.subscribe(() => {
		throw new Error("x");
	});
	t.subscribe(ok);
	vi.advanceTimersByTime(1000);
	expect(ok).toHaveBeenCalledTimes(1);
});

test("unsubscribe is idempotent and does not affect other subscribers", () => {
	vi.useFakeTimers();
	const t = createProgressTicker(1000);
	const a = vi.fn(),
		b = vi.fn();
	const ua = t.subscribe(a);
	t.subscribe(b);
	ua();
	ua();
	expect(t.size()).toBe(1);
	vi.advanceTimersByTime(1000);
	expect(a).not.toHaveBeenCalled();
	expect(b).toHaveBeenCalledTimes(1);
});

test("unsubscribing inside a callback is safe and other subscribers still run", () => {
	vi.useFakeTimers();
	const t = createProgressTicker(1000);
	const second = vi.fn();
	let unsubSelf: () => void = vi.fn();
	unsubSelf = t.subscribe(() => {
		unsubSelf();
	});
	t.subscribe(second);
	vi.advanceTimersByTime(1000);
	expect(second).toHaveBeenCalledTimes(1);
	expect(t.size()).toBe(1);
	vi.advanceTimersByTime(1000);
	expect(second).toHaveBeenCalledTimes(2);
});

test("re-subscribing after the timer stopped restarts exactly one timer", () => {
	vi.useFakeTimers();
	const t = createProgressTicker(1000);
	const u = t.subscribe(vi.fn());
	u();
	expect(vi.getTimerCount()).toBe(0);
	const b = vi.fn();
	t.subscribe(b);
	expect(vi.getTimerCount()).toBe(1);
	vi.advanceTimersByTime(1000);
	expect(b).toHaveBeenCalledTimes(1);
});

test("size() reflects subscribers", () => {
	const t = createProgressTicker(1000);
	expect(t.size()).toBe(0);
	const u1 = t.subscribe(vi.fn());
	const u2 = t.subscribe(vi.fn());
	expect(t.size()).toBe(2);
	u1();
	expect(t.size()).toBe(1);
	u2();
	expect(t.size()).toBe(0);
});

test("same callback subscribed twice is counted and unsubscribed independently", () => {
	vi.useFakeTimers();
	const t = createProgressTicker(1000);
	const cb = vi.fn();
	const u1 = t.subscribe(cb);
	t.subscribe(cb);
	expect(t.size()).toBe(2);
	u1();
	expect(t.size()).toBe(1);
	vi.advanceTimersByTime(1000);
	expect(cb).toHaveBeenCalledTimes(1);
});

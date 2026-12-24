// When to ask for a store rating. Google and Apple both say: ask after the person has
// had a few good moments, never mid-task, never with an "enjoying the app?" question
// first, and not often. The stores also cap how often their card really appears, so
// this keeps a count of good moments and asks at most once every 120 days.
import { requestReview } from "./native";

const KEY = "review.v1";
const GAP_MS = 120 * 24 * 60 * 60 * 1000;

interface State {
  count: number;
  askedAt: number;
}

function load(): State {
  try {
    return { count: 0, askedAt: 0, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
  } catch {
    return { count: 0, askedAt: 0 };
  }
}

function store(s: State): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage blocked: we just won't ask */
  }
}

/** Count a good moment (a finished practice, a night's sleep, a saved photo, a read). */
export function noteGoodMoment(weight = 1): void {
  const s = load();
  s.count += weight;
  store(s);
}

/** At a calm moment, ask for a rating once enough good moments have been counted. */
export function askIfDue(needed: number): void {
  const s = load();
  if (s.count < needed || Date.now() - s.askedAt < GAP_MS) return;
  s.count = 0;
  s.askedAt = Date.now();
  store(s);
  window.setTimeout(requestReview, 700);
}

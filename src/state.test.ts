import { describe, expect, it } from "vitest";
import { ConnectionState } from "./state.js";

describe("ConnectionState", () => {
  it("reports only actual status transitions", () => {
    const state = new ConnectionState();
    expect(state.status).toBe("idle");
    expect(state.transition("idle")).toBe(false);
    expect(state.transition("connecting")).toBe(true);
    expect(state.status).toBe("connecting");
    expect(state.transition("connecting")).toBe(false);
    expect(state.transition("open")).toBe(true);
  });

  it("keeps suspend as the winning abort cause", () => {
    const state = new ConnectionState();
    state.abortWith("rotate");
    expect(state.suspend("offline")).toBe(true);
    expect(state.suspended).toBe("offline");

    // Once suspended, other causes cannot overwrite it.
    state.abortWith("idle");
    state.abortWith("handover");
    expect(state.takeCause()).toBe("suspend");
    expect(state.takeCause()).toBeNull();
  });

  it("ignores duplicate suspend and refuses to suspend after finish", () => {
    const state = new ConnectionState();
    expect(state.suspend("hidden")).toBe(true);
    expect(state.suspend("offline")).toBe(false);
    expect(state.suspended).toBe("hidden");

    state.wake();
    expect(state.suspended).toBeNull();

    expect(state.finish()).toBe(true);
    expect(state.finish()).toBe(false);
    expect(state.suspend("offline")).toBe(false);
  });

  it("clears only the matching cause when specified", () => {
    const state = new ConnectionState();
    state.abortWith("idle");
    state.clearCause("handover");
    expect(state.takeCause()).toBe("idle");

    state.abortWith("handover");
    state.clearCause("handover");
    expect(state.takeCause()).toBeNull();
  });

  it("reopen clears finished, suspended and cause without altering status", () => {
    const state = new ConnectionState();
    state.transition("closed");
    state.suspend("offline");
    state.finish();

    state.reopen();
    expect(state.finished).toBe(false);
    expect(state.suspended).toBeNull();
    expect(state.takeCause()).toBeNull();
    expect(state.status).toBe("closed");
  });
});

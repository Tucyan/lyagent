import { describe, expect, it } from "vitest";
import { CourseDeleteBlockedError, CourseWriteBarrier } from "../src/api/course-write-barrier.js";

describe("course write barrier", () => {
  it("defers background work during the delete preflight and runs it if the preflight rejects", async () => {
    const gate = new CourseWriteBarrier(async () => false);
    let unblock!: () => void;
    const preflight = new Promise<void>((resolve) => { unblock = resolve; });
    let started = false;
    const deleting = gate.remove("course", async () => {
      await preflight;
      throw new CourseDeleteBlockedError();
    });
    const deletionChecked = expect(deleting).rejects.toBeInstanceOf(CourseDeleteBlockedError);
    const background = gate.writeBackground("course", () => { started = true; });
    await Promise.resolve();
    expect(started).toBe(false);
    unblock();
    await deletionChecked;
    await background;
    expect(started).toBe(true);
  });

  it("rejects deletion before background work finishes admitting its task", async () => {
    const gate = new CourseWriteBarrier(async () => false);
    let unblock!: () => void;
    const pending = new Promise<void>((resolve) => { unblock = resolve; });
    const background = gate.writeBackground("course", () => pending);
    await expect(gate.remove("course", async () => undefined)).rejects.toBeInstanceOf(CourseDeleteBlockedError);
    unblock();
    await background;
  });
});

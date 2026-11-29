export class CourseDeleteBlockedError extends Error {
  constructor(message = "课程仍有任务或操作正在进行，请等待完成后再永久删除。") {
    super(message);
    this.name = "CourseDeleteBlockedError";
  }
}

/** Keeps deletion exclusive against request handlers that may still create course data. */
export class CourseWriteBarrier {
  private readonly writes = new Map<symbol, readonly string[] | undefined>();
  private readonly deletions = new Map<string, Promise<void>>();

  constructor(private readonly deletionPending: (courseId: string) => Promise<boolean>) {}

  async write<T>(resolveCourseIds: () => Promise<readonly string[] | undefined>, action: () => Promise<T> | T): Promise<T> {
    const operation = Symbol();
    this.writes.set(operation, undefined);
    try {
      const courseIds = (await resolveCourseIds())?.map((courseId) => courseId.toLowerCase());
      this.writes.set(operation, courseIds);
      if ((!courseIds && this.deletions.size > 0)
        || courseIds?.some((courseId) => this.deletions.has(courseId))
        || (courseIds && (await Promise.all(courseIds.map(this.deletionPending))).some(Boolean)))
        throw new CourseDeleteBlockedError("课程正在删除。请在课程总览等候删除完成或重试永久删除。");
      return await action();
    } finally {
      this.writes.delete(operation);
    }
  }

  async writeBackground<T>(courseId: string, action: () => Promise<T> | T): Promise<T> {
    const key = courseId.toLowerCase();
    let deletion: Promise<void> | undefined;
    while ((deletion = this.deletions.get(key))) await deletion;
    return this.write(async () => [key], action);
  }

  async remove<T>(courseId: string, action: () => Promise<T>): Promise<T> {
    const key = courseId.toLowerCase();
    if (this.deletions.has(key) || Array.from(this.writes.values()).some((courses) => !courses || courses.includes(key)))
      throw new CourseDeleteBlockedError();
    let release!: () => void;
    this.deletions.set(key, new Promise<void>((resolve) => { release = resolve; }));
    try { return await action(); }
    finally {
      this.deletions.delete(key);
      release();
    }
  }
}

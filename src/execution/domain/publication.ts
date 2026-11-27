/** Aggregate for the single-root, single-optional-group vertical slice. */
export class Publication {
  #phase: "new" | "open" | "complete" = "new";
  #ids: readonly string[] = [];
  #pending = false;
  #seq = 0;

  get pending(): boolean {
    return this.#pending;
  }
  get complete(): boolean {
    return this.#phase === "complete";
  }
  get ids(): readonly string[] {
    return this.#ids;
  }
  get nextSeq(): number {
    return this.#seq;
  }

  initial(ids: readonly string[], requested: boolean): void {
    if (this.#phase !== "new" || new Set(ids).size !== ids.length) {
      throw new Error("INVALID_INITIAL");
    }
    this.#ids = Object.freeze([...ids]);
    this.#pending = requested && ids.length > 0;
    this.#phase = "open";
    this.#seq++;
  }

  patch(ids: readonly string[]): void {
    const expected = new Set(this.#ids);
    if (
      this.#phase !== "open" ||
      !this.#pending ||
      ids.length !== expected.size ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !expected.has(id))
    ) {
      throw new Error("INVALID_PATCH");
    }
    this.#pending = false;
    this.#seq++;
  }

  finish(): void {
    if (this.#phase !== "open") {
      throw new Error("INVALID_COMPLETE");
    }
    this.#pending = false;
    this.#phase = "complete";
    this.#seq++;
  }
}

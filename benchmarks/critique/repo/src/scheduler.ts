/**
 * Seeded calibration flaw: a plain boolean flag guards run(), so two
 * concurrent callers can both pass the check before either sets it.
 */
export class JobRunner {
  private running = false;

  async run(job: () => Promise<void>): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    await job();
    this.running = false;
  }
}

import type { JobOptions } from 'bull';

/**
 * Keeps jobs the way Bull does: a job whose id is still held is dropped, and a
 * finished one holds its id unless it is removed.
 */
export class FakeQueue<T = any> {
  jobs: { data: T; options: JobOptions; failed?: boolean }[] = [];
  /** Runs whenever a job is added. */
  onAdd: () => unknown = () => undefined;

  async add(data: T, options: JobOptions = {}) {
    await this.onAdd();
    const held =
      options.jobId !== undefined &&
      this.jobs.some((job) => job.options.jobId === options.jobId);
    if (!held) {
      this.jobs[options.lifo ? 'unshift' : 'push']({ data, options });
    }
  }

  /** The jobs still to run, next one first. */
  get waiting(): T[] {
    return this.jobs.filter(({ failed }) => !failed).map(({ data }) => data);
  }

  /** Fails every waiting job for good. */
  failAll() {
    this.jobs = this.jobs
      .filter(({ options }) => !options.removeOnFail)
      .map((job) => ({ ...job, failed: true }));
  }
}

// The Review page's buttons as one code path (Forge #358): the PC's Review page (IPC) and the phone's
// Review tab (commands through Supabase, ReviewRemote) both merge and send back through these, so
// there is exactly one merge implementation: the merge queue (Forge #325) running ReviewService.merge.
// Node-only.
import type { Task } from '../db/model.ts'
import type { MergeQueue } from './merge-queue.ts'
import type { MergeQueueEntry } from './model.ts'
import type { ReviewService } from './service.ts'

export interface ReviewActionsOptions {
  review: ReviewService
  queue: MergeQueue
  /** Start each repo's next merge (the app: MergeQueue.pump with its errors swallowed) */
  pump: () => void
}

export class ReviewActions {
  private readonly o: ReviewActionsOptions

  constructor(o: ReviewActionsOptions) {
    this.o = o
  }

  /**
   * Merge: add the item to the merge queue at the branch tip Matt confirmed and start it. Answers with
   * the entry's state one tick after pumping (Forge #339: a conflict stops synchronously, so the
   * answer already says "stopped" instead of "queued").
   */
  async merge(taskId: number, tip: string): Promise<MergeQueueEntry> {
    const entry = this.o.queue.enqueue(taskId, tip)
    this.o.pump()
    await new Promise((r) => setImmediate(r))
    return this.o.queue.get(entry.id) ?? entry
  }

  /** Send back: Matt's note + status todo, so the queue builds it again. */
  sendBack(taskId: number, note: string): Task {
    return this.o.review.sendBack(taskId, note)
  }
}

/**
 * Priority queue with stable FIFO ordering for identical priority items.
 */

import type { Queue } from "./queue.js";

interface PriorityNode<T> {
  item: T;
  priority: number;
  sequence: number;
}

export class PriorityQueue<T> implements Queue<T> {
  private heap: PriorityNode<T>[] = [];
  private sequenceCounter = 0;

  get size(): number {
    return this.heap.length;
  }

  get isEmpty(): boolean {
    return this.heap.length === 0;
  }

  enqueue(item: T, priority = 0): void {
    const node: PriorityNode<T> = {
      item,
      priority,
      sequence: ++this.sequenceCounter,
    };

    this.heap.push(node);
    this.siftUp(this.heap.length - 1);
  }

  dequeue(): T | undefined {
    if (this.heap.length === 0) {
      return undefined;
    }

    const root = this.heap[0];
    const last = this.heap.pop()!;

    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.siftDown(0);
    }

    return root.item;
  }

  peek(): T | undefined {
    return this.heap.length > 0 ? this.heap[0].item : undefined;
  }

  /**
   * Dequeues the highest-priority item matching the predicate.
   */
  dequeueMatching(predicate: (item: T) => boolean): T | undefined {
    if (this.heap.length === 0) return undefined;

    // Fast-path: root matches
    if (predicate(this.heap[0].item)) {
      return this.dequeue();
    }

    // Search for best candidate among heap nodes
    let bestIndex = -1;
    for (let i = 1; i < this.heap.length; i++) {
      if (predicate(this.heap[i].item)) {
        if (bestIndex === -1 || this.compare(this.heap[i], this.heap[bestIndex]) < 0) {
          bestIndex = i;
        }
      }
    }

    if (bestIndex === -1) return undefined;

    const matchedItem = this.heap[bestIndex].item;
    const last = this.heap.pop()!;
    if (bestIndex < this.heap.length) {
      this.heap[bestIndex] = last;
      this.siftDown(bestIndex);
      this.siftUp(bestIndex);
    }
    return matchedItem;
  }

  /**
   * Dequeues the oldest item in the queue (smallest insertion sequence),
   * avoiding dropping the highest-priority item during overflow handling.
   */
  dequeueOldest(): T | undefined {
    if (this.heap.length === 0) return undefined;

    let oldestIndex = 0;
    for (let i = 1; i < this.heap.length; i++) {
      if (this.heap[i].sequence < this.heap[oldestIndex].sequence) {
        oldestIndex = i;
      }
    }

    const oldestItem = this.heap[oldestIndex].item;
    const last = this.heap.pop()!;
    if (oldestIndex < this.heap.length) {
      this.heap[oldestIndex] = last;
      this.siftDown(oldestIndex);
      this.siftUp(oldestIndex);
    }
    return oldestItem;
  }

  clear(): void {
    this.heap = [];
    this.sequenceCounter = 0;
  }

  remove(predicate: (item: T) => boolean): boolean {
    const index = this.heap.findIndex((node) => predicate(node.item));
    if (index === -1) {
      return false;
    }

    const last = this.heap.pop()!;
    if (index < this.heap.length) {
      this.heap[index] = last;
      this.siftDown(index);
      this.siftUp(index);
    }

    return true;
  }

  toArray(): T[] {
    return this.toSortedArray();
  }

  toSortedArray(): T[] {
    if (this.heap.length <= 1) {
      return this.heap.map((n) => n.item);
    }
    return [...this.heap]
      .sort((a, b) => this.compare(a, b))
      .map((n) => n.item);
  }

  private compare(a: PriorityNode<T>, b: PriorityNode<T>): number {
    if (a.priority !== b.priority) {
      // Higher priority value comes first
      return b.priority - a.priority;
    }
    // Equal priority: smaller sequence number (enqueued earlier) comes first
    return a.sequence - b.sequence;
  }

  private siftUp(index: number): void {
    let current = index;
    while (current > 0) {
      const parent = Math.floor((current - 1) / 2);
      if (this.compare(this.heap[current], this.heap[parent]) < 0) {
        this.swap(current, parent);
        current = parent;
      } else {
        break;
      }
    }
  }

  private siftDown(index: number): void {
    let current = index;
    const length = this.heap.length;

    while (true) {
      let candidate = current;
      const left = 2 * current + 1;
      const right = 2 * current + 2;

      if (left < length && this.compare(this.heap[left], this.heap[candidate]) < 0) {
        candidate = left;
      }

      if (right < length && this.compare(this.heap[right], this.heap[candidate]) < 0) {
        candidate = right;
      }

      if (candidate !== current) {
        this.swap(current, candidate);
        current = candidate;
      } else {
        break;
      }
    }
  }

  private swap(i: number, j: number): void {
    const temp = this.heap[i];
    this.heap[i] = this.heap[j];
    this.heap[j] = temp;
  }
}

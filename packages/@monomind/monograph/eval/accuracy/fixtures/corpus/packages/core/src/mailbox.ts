export class Mailbox {
  private queue: string[] = [];

  push(message: string): void {
    this.queue[this.queue.length] = message;
  }
}

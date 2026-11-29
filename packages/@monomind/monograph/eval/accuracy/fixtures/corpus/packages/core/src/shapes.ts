export interface Runner {
  run(): void;
}

export abstract class Base {
  abstract id(): string;
}

export class Impl extends Base implements Runner {
  handler = (): string => this.id();

  id(): string {
    return 'impl';
  }

  run(): void {
    this.handler();
  }
}

export function schedule(runner: Runner): void {
  runner.run();
}

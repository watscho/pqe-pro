export interface NextServer {
  readonly origin: string;
  readonly exited: Promise<number | null>;
  printed(pattern: RegExp): Promise<void>;
  stop(): Promise<number | null>;
}
export interface NextApp {
  readonly directory: string;
  build(bundler: "webpack" | "turbopack", env?: Readonly<Record<string, string>>): Promise<string>;
  start(
    env?: Readonly<Record<string, string>>,
    developmentBundler?: "webpack" | "turbopack",
  ): Promise<NextServer>;
  remove(): Promise<void>;
}
export function createApp(source: string): Promise<NextApp>;

export interface CursorCodec<T> {
  seal(payload: T, binding: string): string;
  open(value: string, binding: string): T;
}

export const ExitCode = {
  Success: 0,
  Unexpected: 1,
  Usage: 2,
  Unauthorized: 3,
  Forbidden: 4,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export type ErrorExitCode = Exclude<ExitCode, typeof ExitCode.Success>;

export const ERROR_NAMES: Record<ErrorExitCode, string> = {
  [ExitCode.Unexpected]: "unexpected_error",
  [ExitCode.Usage]: "usage_error",
  [ExitCode.Unauthorized]: "unauthorized",
  [ExitCode.Forbidden]: "forbidden",
};

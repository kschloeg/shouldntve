/** Anything but a whole number, 0 or more, means the fallback. */
export function envLimit(name: string, fallback: number) {
  const value = process.env[name]?.trim();
  return value && /^\d+$/.test(value) ? Number(value) : fallback;
}

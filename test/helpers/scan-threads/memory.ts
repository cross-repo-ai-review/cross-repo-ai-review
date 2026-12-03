// A scan that needs more memory than it is given.
const hoard: number[][] = [];
for (;;) hoard.push(Array.from({ length: 1_000_000 }, (_, i) => i));

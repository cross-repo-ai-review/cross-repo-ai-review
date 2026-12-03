export const useToggle = (initial = false): [boolean, () => void] => [initial, () => undefined];

export async function* stream(url: string) {
  yield url;
}

export default 'never re-exported by export *';

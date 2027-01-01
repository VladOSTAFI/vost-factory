declare module "picomatch" {
  type Matcher = (input: string) => boolean;
  type Options = { dot?: boolean; nocase?: boolean };
  function picomatch(glob: string | string[], options?: Options): Matcher;
  export default picomatch;
}

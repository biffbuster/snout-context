declare module "*.browser.js" {
  const script: string;
  export default script;
}

declare module "*.css" {
  const style: string;
  export default style;
}

declare module "*.png" {
  const image: Uint8Array;
  export default image;
}

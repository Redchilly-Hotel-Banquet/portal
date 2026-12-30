import { toCanvas } from "html-to-image";

/** Saves what is on screen inside `node` as a WebP. Elements marked data-no-capture are left out. */
export async function downloadScreenshot(node: HTMLElement, fileName: string) {
  const background = getComputedStyle(document.body).backgroundColor || "#ffffff";
  const canvas = await toCanvas(node, {
    pixelRatio: 2,
    cacheBust: true,
    backgroundColor: background,
    filter: (element) => !(element instanceof HTMLElement && element.dataset.noCapture !== undefined),
  });
  const webp = canvas.toDataURL("image/webp", 0.92);
  const link = document.createElement("a");
  link.href = webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
  link.download = fileName;
  link.click();
}

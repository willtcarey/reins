/**
 * The browser's own copy writes the page's computed styles into the HTML (the dark theme's background and colours),
 * which a mail client then keeps. This copies the selected HTML with only its structure: the elements, and the
 * attributes that carry content (links, images, table alignment).
 */

const KEPT_ATTRIBUTES = new Set(["href", "src", "alt", "title", "align", "colspan", "rowspan"]);

/** The selection's HTML and text, without the app's look, when it lies all within `root`; null otherwise. */
export function cleanSelection(selection: Selection | null, root: Element): { html: string; text: string } | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;

  // A range's contents leave out the elements around it: a list's items come without their list, a bold word
  // without its bold. The browser puts them back; so does this.
  let content: Node = range.cloneContents();
  const common = range.commonAncestorContainer;
  for (let element = common instanceof Element ? common : common.parentElement; element && element !== root; element = element.parentElement) {
    const wrapper = element.cloneNode(false);
    wrapper.appendChild(content);
    content = wrapper;
  }

  const holder = root.ownerDocument.createElement("div");
  holder.appendChild(content);
  // Lit's markers.
  const comments = root.ownerDocument.createTreeWalker(holder, NodeFilter.SHOW_COMMENT);
  const markers: Node[] = [];
  while (comments.nextNode()) markers.push(comments.currentNode);
  for (const marker of markers) marker.parentNode?.removeChild(marker);
  for (const element of holder.querySelectorAll("*")) {
    // A Mermaid diagram's SVG needs its own attributes to draw.
    if (element.closest("svg")) continue;
    for (const name of element.getAttributeNames()) {
      if (!KEPT_ATTRIBUTES.has(name)) element.removeAttribute(name);
    }
  }
  // The prose wrapper is left with no attributes and adds nothing.
  while (holder.childNodes.length === 1 && holder.firstElementChild?.tagName === "DIV" && holder.firstElementChild.attributes.length === 0) {
    holder.replaceChildren(...holder.firstElementChild.childNodes);
  }
  return { html: holder.innerHTML, text: selection.toString() };
}

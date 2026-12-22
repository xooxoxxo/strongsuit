import { suit } from "./api";

const out = document.querySelector<HTMLPreElement>("#out")!;

try {
  out.textContent = JSON.stringify(await suit(["list"]), null, 2);
} catch (e) {
  out.textContent = String(e);
}

import { searchText, type SearchOptions } from "./search";

self.onmessage = (
  event: MessageEvent<{ text: string; options: SearchOptions }>,
) => {
  try {
    self.postMessage({
      results: searchText(event.data.text, event.data.options),
    });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

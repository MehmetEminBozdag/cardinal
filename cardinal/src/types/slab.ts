export type SlabIndex = number & { readonly __slabIndex: unique symbol };

// JSON arrays and native binary views expose the same read-only IDs to consumers.
export type ResultIds = ArrayLike<SlabIndex>;

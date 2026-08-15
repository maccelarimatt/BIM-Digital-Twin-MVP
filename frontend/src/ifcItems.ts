import type * as FRAGS from "@thatopen/fragments";

/**
 * Restrict a category's local IDs by the IFC Name attribute.
 *
 * New lab objects share broad IFC categories with existing assets (for
 * example, the shelving is IfcFurniture alongside the workbenches). Using
 * the authored names lets callers style or label only the intended objects
 * without flattening the source model's multi-material finishes.
 */
export async function filterItemIdsByName(
  model: FRAGS.FragmentsModel,
  ids: number[],
  namePattern: RegExp,
): Promise<number[]> {
  const stablePattern = cloneStablePattern(namePattern);

  try {
    const matches = await model.getItemsByQuery(
      {
        attributes: {
          queries: [{ name: /^Name$/i, value: stablePattern }],
        },
      },
      { localIds: ids },
    );
    if (matches.length > 0) return matches;
  } catch (err) {
    console.warn("IFC name query failed; falling back to item data", err);
  }

  // Compatibility fallback for Fragments versions whose attribute-query
  // index does not include Name. getItemsData preserves the requested order.
  const data = await model.getItemsData(ids, {
    attributes: ["Name"],
    attributesDefault: false,
  });
  return ids.filter((_, index) => {
    const item = data[index];
    if (!item) return false;
    const entry = Object.entries(item).find(([key]) => /^Name$/i.test(key));
    if (!entry || Array.isArray(entry[1])) return false;
    return cloneStablePattern(namePattern).test(String(entry[1].value ?? ""));
  });
}

function cloneStablePattern(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
}

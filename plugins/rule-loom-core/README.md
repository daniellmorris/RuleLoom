# rule-loom-core

`rule-loom-core` ships a growing catalog of closures you can drop into any RuleLoom flow. Load the plugin manifest from YAML to register the native `core.*` closures. HTTP and scheduler inputs/closures now live in their own plugins.

## Available Closures

| Closure | Description |
| --- | --- |
| `core.assign` | Write or merge values into `state` using JSON path syntax. |
| `core.respond` | Populate `state.response` (status/body/headers) for HTTP flows. |
| `core.log` | Log messages through the configured logger. |
| `core.truthy` | Returns `true` if the supplied value is truthy. |
| `core.equals` | Deep equality comparison between `left` and `right`. |
| `core.greater-than` / `core.less-than` | Numeric comparisons (after coercion). |
| `core.includes` | Checks arrays/strings/object values for membership. |
| `core.length` | Returns the length/size of arrays, strings, or objects. |
| `core.for-each` | Iterates over a `collection` and runs inline `steps` for each item; exposes `state.currentItem` and `state.currentIndex`. |
| `core.date-add` / `core.date-parse` / `core.date-format` | Date arithmetic, non-throwing parse results, and timezone-aware formatting. |
| `core.string-replace` / `core.string-split` / `core.string-slugify` | Common string transforms with predictable empty-search and slug behavior. |
| `core.collection-map` / `core.collection-filter` / `core.collection-reduce` | Collection pluck/filter/reduce helpers that preserve `false`, `0`, and empty string comparison values. |
| `core.math-add` / `core.math-subtract` / `core.math-multiply` / `core.math-divide` / `core.math-round` | Numeric helpers for arithmetic and rounding. |

## Configuration

```yaml
plugins:
  - source: file
    path: ./plugins/rule-loom-core
```

Closure metadata lives in [the plugin manifest](ruleloom.manifest.yaml).

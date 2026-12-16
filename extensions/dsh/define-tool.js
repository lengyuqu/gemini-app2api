/**
 * A minimal, dependency-free `defineTool`.
 *
 * The Host ships `defineTool` in `@deepseek-ai/dsh-tools`, but a bundle that
 * imported it would need that package resolvable at runtime, and the profile
 * does not install Host packages into a plugin's own tree. What the Host
 * actually requires of a registered definition is narrow — `assertToolDefinition`
 * checks `output.schema` and `output.render` — so this module reimplements the
 * two things `defineTool` genuinely adds: argument validation against the
 * declared parameter schema, and the `output` wrapper.
 *
 * The parameter shape is the author-facing one (`required: true` per property),
 * not raw JSON Schema, so a tool body reads like the Host's own tools do.
 */

/**
 * Validate one value against the Host's supported JSON Schema subset.
 * @param schema - schema node to check against.
 * @param value - candidate value.
 * @param path - diagnostic path of the value.
 * @returns every violation, empty when the value conforms.
 */
function violationsOf(schema, value, path) {
  if (schema === null || typeof schema !== 'object') return [];
  const at = path.length === 0 ? 'arguments' : path;
  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter((branch) => violationsOf(branch, value, path).length === 0);
    return matched.length === 1 ? [] : [`${at} must match exactly one allowed shape`];
  }
  if (schema.const !== undefined && value !== schema.const) {
    return [`${at} must equal ${JSON.stringify(schema.const)}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return [`${at} must be one of: ${schema.enum.join(', ')}`];
  }
  switch (schema.type) {
    case undefined:
      return [];
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return [`${at} must be an object`];
      }
      const out = [];
      const properties = schema.properties ?? {};
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key)) out.push(`${at}.${key} is required`);
      }
      for (const [key, child] of Object.entries(properties)) {
        if (!Object.hasOwn(value, key)) continue;
        out.push(...violationsOf(child, value[key], `${at}.${key}`));
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(properties, key)) out.push(`${at}.${key} is not a supported parameter`);
        }
      }
      return out;
    }
    case 'array': {
      if (!Array.isArray(value)) return [`${at} must be an array`];
      if (schema.items === undefined) return [];
      return value.flatMap((item, index) => violationsOf(schema.items, item, `${at}[${index}]`));
    }
    case 'string':
      return typeof value === 'string' ? [] : [`${at} must be a string`];
    case 'boolean':
      return typeof value === 'boolean' ? [] : [`${at} must be a boolean`];
    case 'integer':
      return Number.isInteger(value) ? [] : [`${at} must be an integer`];
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? [] : [`${at} must be a number`];
    case 'null':
      return value === null ? [] : [`${at} must be null`];
    default:
      return [`${at} declares an unsupported schema type`];
  }
}

/**
 * Convert the author-facing parameter map into a JSON Schema object root.
 * @param parameters - one entry per accepted argument.
 * @returns the object schema the Host validates calls against.
 */
export function parameterSchema(parameters) {
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(parameters)) {
    const { required: isRequired, ...rest } = spec;
    properties[key] = rest;
    if (isRequired === true) required.push(key);
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

/**
 * Normalize an author-facing value schema into the Host's JSON Schema subset.
 *
 * The author writes `required: true` per property, which is a convenience this
 * module owns; the Host's validator rejects it as an unknown keyword. Every
 * object node therefore becomes a real `required: [...]` array here, and a
 * nested object states `additionalProperties` explicitly because the Host
 * never infers it.
 * @param spec - author-facing schema node.
 * @returns the equivalent node in the Host's subset.
 */
export function valueSchema(spec) {
  if (spec === null || typeof spec !== 'object') return spec;
  if (Array.isArray(spec.oneOf)) {
    const { oneOf, ...rest } = spec;
    return { ...rest, oneOf: oneOf.map(valueSchema) };
  }
  if (spec.type === 'array') {
    return { ...spec, ...(spec.items === undefined ? {} : { items: valueSchema(spec.items) }) };
  }
  if (spec.type !== 'object' || spec.properties === undefined) return spec;
  const properties = {};
  const required = [];
  for (const [key, child] of Object.entries(spec.properties)) {
    const { required: isRequired, ...rest } = child;
    properties[key] = valueSchema(rest);
    if (isRequired === true) required.push(key);
  }
  const { properties: _properties, required: _required, ...rest } = spec;
  return {
    ...rest,
    properties,
    additionalProperties: spec.additionalProperties === true,
    ...(required.length > 0 ? { required } : {}),
  };
}

/**
 * Define one tool whose arguments are validated before its body runs.
 * @param options - name, description, parameters, output, and execution.
 * @returns a definition ready for `ctx.tools.register`.
 */
export function defineTool(options) {
  const schema = parameterSchema(options.parameters);
  const tool = {
    name: options.name,
    description: options.description,
    parameters: schema,
    output: {
      schema: valueSchema(options.output.schema),
      render(args, value) {
        return options.output.render(args, value);
      },
      ...(options.output.presentationMeta === undefined
        ? {}
        : { presentationMeta: (args, value) => options.output.presentationMeta(args, value) }),
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.guidance === undefined ? {} : { guidance: options.guidance }),
    async execute(args, exec) {
      const violations = violationsOf(schema, args, '');
      if (violations.length > 0) {
        const error = new Error(`invalid arguments for ${options.name}: ${violations.join('; ')}`);
        error.code = 'INVALID_TOOL_ARGUMENTS';
        throw error;
      }
      return options.execute(args, exec);
    },
  };
  if (options.isConcurrencySafe !== undefined) {
    tool.isConcurrencySafe = (args) => (
      violationsOf(schema, args, '').length === 0 && options.isConcurrencySafe(args)
    );
  }
  return tool;
}

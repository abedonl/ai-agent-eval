/**
 * Console input errors shared by the scenario editors. Kept in a leaf module so the step schema,
 * the assertion schema and the scenario schema can all throw the same error class without an
 * import cycle between them.
 */
export class ScenarioInputError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

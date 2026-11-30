export class InventoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryError";
  }
}

/**
 * The file changed on disk and a pending change could not be applied to the new content (or the new content is not
 * valid). Nothing was overwritten. Subclass of InventoryError so existing handlers still catch it; the portal maps it to 409.
 */
export class InventoryConflictError extends InventoryError {
  constructor(message: string) {
    super(message);
    this.name = "InventoryConflictError";
  }
}

/** The file on disk cannot be parsed or validated (a writer may still be working on it). */
export class InvalidDiskError extends InventoryConflictError {}

/**
 * A guided sign-in (typed email and password) was asked of a recipe that has no `login.form`: its sign-in happens in the browser
 * window. The portal maps it to the code `no-sign-in-form` and shows its own text in the interface language.
 */
export class SignInFormMissingError extends InventoryError {
  readonly code = "no-sign-in-form" as const;
  constructor(recipeId: string) {
    super(`The recipe ${recipeId} has no guided sign-in (login.form): sign in in the browser window instead.`);
    this.name = "SignInFormMissingError";
  }
}

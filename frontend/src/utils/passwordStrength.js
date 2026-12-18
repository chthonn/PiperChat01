// utils/passwordStrength.js
// Scores password strength based on length and character variety.
// Returns: { score (0-6), label ("Weak" | "Medium" | "Strong"), color }
//
// Password requirements mirror the server's strong-password validator
// (server/src/validators/commonValidators.js) so the meter never reports
// "Strong" for a password the signup API would reject.

export function getPasswordRules(password = "") {
  return {
    minLength: password.length >= 7,
    hasLower: /[a-z]/.test(password),
    hasUpper: /[A-Z]/.test(password),
    hasNumber: /[0-9]/.test(password),
  };
}

export function meetsPasswordRequirements(password) {
  const rules = getPasswordRules(password);
  return (
    rules.minLength && rules.hasLower && rules.hasUpper && rules.hasNumber
  );
}

export function getMissingPasswordRequirements(password) {
  const rules = getPasswordRules(password);
  const labels = {
    minLength: "7+ characters",
    hasLower: "lowercase letter",
    hasUpper: "uppercase letter",
    hasNumber: "number",
  };
  return Object.entries(rules)
    .filter(([, ok]) => !ok)
    .map(([key]) => labels[key]);
}

export function getPasswordStrength(password) {
  if (!password) {
    return { score: 0, label: "", color: "rgba(255,255,255,0.1)" };
  }

  let score = 0;

  // Length factors
  if (password.length >= 7) score++;
  if (password.length >= 12) score++;

  // Character variety factors
  if (/[a-z]/.test(password)) score++;
  if (/[A-Z]/.test(password)) score++;
  if (/[0-9]/.test(password)) score++;
  if (/[^a-zA-Z0-9]/.test(password)) score++;

  // Normalize score to 0-6 scale
  let normalized = Math.min(score, 6);

  // Never report "Strong" for a password the server would reject.
  if (!meetsPasswordRequirements(password) && normalized > 4) {
    normalized = 4;
  }

  if (normalized <= 2) {
    return { score: normalized, label: "Weak", color: "#ef4444" };
  } else if (normalized <= 4) {
    return { score: normalized, label: "Medium", color: "#eab308" };
  } else {
    return { score: normalized, label: "Strong", color: "#22c55e" };
  }
}

const allowedRoots = new Set([
  "context",
  "auth", "tenant", "audit", "organization", "action-center", "workflows", "workflow-instances", "qms-access", "qms-projects", "processes", "controls", "control-instances", "control-activities", "control-evidence-requirements", "control-instance-activities", "control-instance-evidence", "documents", "risks", "nonconformities", "capas", "internal-audits",
]);
const namedSegment = /^[a-z][a-z-]*$/;
const uuidSegment = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const employeePhotoUploadLimit = 2_000_000;

export function isAllowedIdentityPath(path: string[]): boolean {
  if (path[0] === "customer-requirements") {
    if (path.length === 1) return true;
    if (!uuidSegment.test(path[1])) return false;
    if (path.length === 3) return ["versions", "decision", "communications", "releases", "designs"].includes(path[2]);
    return path.length === 5 && ["releases", "designs"].includes(path[2]) && uuidSegment.test(path[3])
      && ["versions", "decision"].includes(path[4]);
  }
  if (path[0] === "management-reviews") {
    return path.length === 1
      || (path.length === 3 && uuidSegment.test(path[1]) && ["versions", "approve"].includes(path[2]));
  }
  if (path[0] === "quality-objectives") {
    return path.length === 1 || (path.length === 2 && path[1] === "owners")
      || (path.length === 3 && uuidSegment.test(path[1]) && ["versions", "measurements"].includes(path[2]));
  }
  if (path[0] === "company-storage") {
    return path.length === 2 && uuidSegment.test(path[1]);
  }
  if (path[0] === "employees") {
    return path.length >= 2 && path.length <= 4 && uuidSegment.test(path[1])
      && (path.length < 3 || uuidSegment.test(path[2]))
      && (path.length < 4 || ["archive", "restore", "photo"].includes(path[3]));
  }
  if (path[0] === "training") {
    if (path[2] === "follow-up") return path.length === 3 && uuidSegment.test(path[1]);
    if (path[2] === "assignments" && ["assessments", "acknowledgment"].includes(path[4])) {
      return uuidSegment.test(path[1]) && uuidSegment.test(path[3])
        && (path.length === 5 || (path.length === 6 && path[5] === "evidence"));
    }
    if (path[2] === "sessions") {
      return path.length >= 3 && path.length <= 6 && uuidSegment.test(path[1])
        && (path.length < 4 || uuidSegment.test(path[3]))
        && (path.length < 5 || ["close", "cancel", "candidates", "attendance"].includes(path[4]))
        && (path.length < 6 || (path[4] === "attendance" && uuidSegment.test(path[5])));
    }
    const commands = path[2] === "courses" ? ["archive", "restore"] : ["complete", "cancel"];
    return path.length >= 3 && path.length <= 5 && uuidSegment.test(path[1])
      && ["courses", "assignments"].includes(path[2])
      && (path.length < 4 || uuidSegment.test(path[3]))
      && (path.length < 5 || commands.includes(path[4]));
  }
  return path.length > 0 && path.length <= 16 && allowedRoots.has(path[0]) &&
    path.slice(1).every((segment) => namedSegment.test(segment) || uuidSegment.test(segment));
}

import { deleteDoc, doc } from "firebase/firestore";
import { auth, db } from "./firebase";
import { trashOneDrive } from "./onedrive";
import { reportIndexCollection } from "../../shared/storage";
import { trashDriveFile } from "./drive";
import { deleteDraft, dropLocal } from "./local";
import { ensureDriveToken } from "./session";
import { forgetServerProcessing } from "./serverProcessing";
import { jobFor, clearJob } from "./pipeline";
import type { ReportData } from "../types";

export interface DeleteOutcome {
  /** False only when nothing was removed and the delete is still retryable. */
  removed: boolean;
  /** What could not be removed, named. Empty means everything is gone. */
  warnings: string[];
}

/**
 * Removes a meeting from all three stores that can hold it.
 *
 * They fail independently, so this reports what survived rather than
 * pretending: a delete that silently leaves the audio and the report in Drive
 * would be a lie, and the user is the one who has to know.
 *
 * Order matters. Drive goes first because it is the only copy of the audio and
 * the only step that can genuinely fail; the local copy goes last so a partial
 * failure still leaves something to retry from.
 */
export async function deleteReport(
  uid: string,
  report: ReportData,
  { fromDrive }: { fromDrive: boolean },
): Promise<DeleteOutcome> {
  const warnings: string[] = [];
  const check = () => {
    if (auth.currentUser?.uid !== uid)
      throw new Error(
        "Das angemeldete Konto hat sich geändert. Die lokale Kopie bleibt erhalten.",
      );
  };
  check();
  const index = reportIndexCollection(report);
  const job = jobFor(report.id, report);
  if (job?.owner === uid && ["saving", "uploading", "analyzing", "exporting"].includes(job.stage))
    return { removed: false, warnings: ["Dieses Meeting wird noch verarbeitet. Bitte vor dem Löschen das Ende der Verarbeitung abwarten."] };
  try {
    // First remove terminal recovery authority, otherwise a later poll can
    // recreate the deleted index from its retained exported checkpoint.
    await forgetServerProcessing(uid, report.id, report);
    check();
    clearJob(report.id, report);
  } catch (cause) {
    return { removed: false, warnings: [cause instanceof Error ? cause.message : "CheatMeet konnte das Löschen nicht vorbereiten. Das Meeting wurde nicht gelöscht. Bitte erneut versuchen. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung."] };
  }

  if (fromDrive) {
    if (report.home?.folderId) {
      try {
        check();
        await trashOneDrive(report.home, report.home.folderId);
        check();
      } catch (cause) {
        warnings.push(
          cause instanceof Error
            ? cause.message
            : "Der OneDrive-Ordner konnte nicht gelöscht werden.",
        );
      }
    } else if (!report.driveFolderId || report.home)
      warnings.push(
        "Für dieses Meeting ist kein Drive-Ordner bekannt; in Drive wurde nichts gelöscht.",
      );
    else
      try {
        const token = await ensureDriveToken();
        check();
        if (!token)
          warnings.push(
            "Google Drive ist nicht verbunden. Die Dateien liegen weiterhin dort.",
          );
        else {
          await trashDriveFile(report.driveFolderId, token);
          check();
        }
      } catch (cause) {
        warnings.push(
          cause instanceof Error
            ? cause.message
            : "Der Drive-Ordner konnte nicht gelöscht werden.",
        );
      }
    // Keeping the local copy is what makes a retry possible: without it the
    // folder id is gone and the Drive files can never be reached again.
    if (warnings.length) return { removed: false, warnings };
  }

  // Firestore's write promise does not settle while offline — it waits for the
  // backend to acknowledge. Unbounded, that hangs the confirmation dialog for
  // good. The mutation is persisted either way and flushes on reconnect, so a
  // timeout is reported as "later", not as a failure.
  let timer: ReturnType<typeof setTimeout>;
  check();
  const pending = deleteDoc(
    doc(db, "users", uid, index, report.id),
  );
  pending.catch(() => {});
  try {
    await Promise.race([
      pending,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), 10_000);
      }),
    ]);
  } catch (cause) {
    warnings.push(
      (cause as Error)?.message === "timeout"
        ? "Der Cloud-Eintrag wird entfernt, sobald wieder eine Verbindung besteht."
        : "Der Eintrag in der Cloud konnte nicht entfernt werden und kann auf einem anderen Gerät wieder auftauchen.",
    );
  } finally {
    clearTimeout(timer!);
  }

  check();
  await deleteDraft(uid, report.id, { index }).catch(() => {});
  check();
  await dropLocal(uid, report.id, { index });
  check();
  return { removed: true, warnings };
}

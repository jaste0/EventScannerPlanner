import { notFound } from "next/navigation";
import WarningPreview from "./warning-preview";

// This page is a local development tool, not a deployed feature.
export default function DevelopmentPreviewPage() {
  if (process.env.NODE_ENV !== "development") notFound();
  return <WarningPreview/>;
}

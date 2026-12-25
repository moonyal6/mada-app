"use client";

/**
 * The clinic's logo beside its name, so the image is decorative. One that fails
 * to load is hidden; the ref catches a server-rendered image that failed before
 * hydration.
 */
export function ClinicLogo({ src }: { src: string }) {
  return (
    // A lint warning only: the route serves the bytes as they are to be shown.
    <img
      key={src}
      className="clinic-logo"
      alt=""
      src={src}
      ref={(img) => {
        if (img?.complete && img.naturalWidth === 0) img.hidden = true;
      }}
      onError={(e) => {
        e.currentTarget.hidden = true;
      }}
    />
  );
}

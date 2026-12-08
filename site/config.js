// Public settings for the website. Everything here is safe to publish:
// the publishable (anon) key only allows what the database's access rules
// allow, and signed-out visitors are allowed nothing.
//
// Fill these in from Supabase: Project Settings > API (see README).
export default {
  libraryName: "Union Church Library",
  supabaseUrl: "https://YOUR-PROJECT.supabase.co",
  supabaseKey: "YOUR-PUBLISHABLE-OR-ANON-KEY",
  // The shared member login. Its password is the church passcode.
  memberEmail: "members@library.invalid",
};

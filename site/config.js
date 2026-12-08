// Public settings for the website. Everything here is safe to publish:
// the publishable (anon) key only allows what the database's access rules
// allow, and signed-out visitors are allowed nothing.
//
// Fill these in from Supabase: Project Settings > API (see README).
export default {
  libraryName: "Union Church Library",
  supabaseUrl: "https://fmlboxolbbquctfesffx.supabase.co",
  supabaseKey: "sb_publishable_f70x54SzCmmebBBp_l1K4g_J4GgX7it",
  // The shared member login. Its password is the church passcode.
  memberEmail: "members@library.invalid",
};

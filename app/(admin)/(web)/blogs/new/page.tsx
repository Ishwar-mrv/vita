import { requireAdminPage } from "@/lib/require-admin";
import BlogForm from "@/components/web/BlogForm";

export default async function NewBlogPage() {
  await requireAdminPage();

  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto space-y-6">

      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
          Create New Blog Post
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
          Write and publish a new article for your audience.
        </p>
      </div>

      {/* Form */}
      <BlogForm />

    </div>
  );
}

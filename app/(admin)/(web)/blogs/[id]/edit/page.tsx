import { requireAdminPage } from "@/lib/require-admin";
import { notFound } from "next/navigation";
import BlogForm from "@/components/web/BlogForm";

export const unstable_instant = false;
import fs from "fs";
import path from "path";

export default async function EditBlogPage(
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  await requireAdminPage();

  // 📄 Fetch blog
  const blogsFilePath = "c:\\Users\\as007\\vision-web\\features\\blog\\data\\blogs.json";

  let blog: any = null;

  try {
    if (fs.existsSync(blogsFilePath)) {
      const fileData = fs.readFileSync(blogsFilePath, "utf-8");
      const blogs = JSON.parse(fileData);
      blog = blogs.find((b: any) => b.id === id);
    }
  } catch (e) {
    console.error("Error fetching blog in admin edit:", e);
  }

  if (!blog) {
    notFound();
  }

  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto space-y-6">

      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
          Edit Blog Post
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
          Update your blog content and publish changes.
        </p>
      </div>

      {/* Form */}
      <BlogForm initialData={blog} />

    </div>
  );
}

import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

plugins {
    alias(libs.plugins.application)
    alias(libs.plugins.kotlin)
}

// 版本号取自最近的 *-android 标签：v0.1.x-android 之后第 N 次提交 → 0.1.N
fun git(vararg args: String): String = runCatching {
    providers.exec {
        commandLine("git", *args)
        isIgnoreExitValue = true
    }.standardOutput.asText.get().trim()
}.getOrDefault("")
val gitVersion = git("describe", "--tags", "--match", "*-android")
val versionParts: List<Int> = Regex("""^v?(\d+)\.(\d+)\.x-android(?:-(\d+)-g[0-9a-f]+)?$""")
    .find(gitVersion)?.destructured
    ?.let { (major, minor, patch) -> listOf(major.toInt(), minor.toInt(), patch.toIntOrNull() ?: 0) }
    ?: listOf(0, 1, 0)
// 有未提交的改动时，版本名加上构建时间（0.1.N-dev.月日时分）：每个安装包都分得清，也不会与正式提交的版本混淆
val appVersion = versionParts.joinToString(".") +
    if (git("status", "--porcelain").isEmpty()) "" else "-dev." + LocalDateTime.now().format(DateTimeFormatter.ofPattern("MMddHHmm"))

// 安装包的文件名：vivorb-版本名-构建类型.apk
base { archivesName = "vivorb-$appVersion" }

android {
    namespace = "com.wangfeiping.vivorb"
    defaultConfig {
        applicationId = "com.wangfeiping.vivorb"
        versionCode = versionParts[0] * 1_000_000 + versionParts[1] * 10_000 + versionParts[2]
        versionName = appVersion
    }
    buildTypes {
        debug { applicationIdSuffix = ".debug" }
        // 内测包，发给人安装试用的都用它：与调试版相同（应用 ID、签名、模拟的商店和广告），只是去掉了没用到的代码，体积小
        create("beta") {
            initWith(getByName("debug"))
            matchingFallbacks += "debug"
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
    }
}

dependencies {
    implementation(project(":core"))
    implementation(project(":game"))
    implementation(project(":wallpaper"))
    implementation(project(":commerce"))
}

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.kotlin.compose)
}

private val PLACEHOLDER_SECRETS =
  setOf(
    "MY_GEMINI_API_KEY",
    "YOUR_API_KEY",
    "YOUR_GEMINI_API_KEY",
    "REPLACE_ME",
    "PLACEHOLDER",
    "UNDEFINED",
    "NULL",
  )

fun isUsableSecret(value: String?): Boolean {
  val trimmed = value?.trim().orEmpty()
  if (trimmed.isEmpty()) return false
  return trimmed.uppercase() !in PLACEHOLDER_SECRETS
}

fun readSecretFromEnvFile(file: java.io.File, keys: List<String>): String {
  if (!file.exists()) return ""
  val map = linkedMapOf<String, String>()
  for (rawLine in file.readLines()) {
    val line = rawLine.trim()
    if (line.isEmpty() || line.startsWith("#")) continue
    val cleanLine = if (line.startsWith("export ")) line.removePrefix("export ").trim() else line
    val eqIdx = cleanLine.indexOf('=')
    if (eqIdx > 0) {
      val k = cleanLine.substring(0, eqIdx).trim()
      val v = cleanLine.substring(eqIdx + 1).trim().removeSurrounding("\"").removeSurrounding("'")
      if (isUsableSecret(v)) map[k] = v
    }
  }
  for (k in keys) {
    val found = map[k]
    if (isUsableSecret(found)) return found!!
  }
  return ""
}

fun resolveBuildSecret(keys: List<String>): String {
  for (key in keys) {
    val envVal = System.getenv(key)?.trim()
    if (isUsableSecret(envVal)) return envVal!!
  }
  for (key in keys) {
    val propVal = (project.findProperty(key) as? String)?.trim()
    if (isUsableSecret(propVal)) return propVal!!
  }
  val envFiles =
    listOf(
      rootProject.file(".env"),
      rootProject.file(".env.local"),
      rootProject.file(".env.production"),
      projectDir.resolve(".env"),
      projectDir.resolve(".env.local"),
      rootProject.file(".env.example"),
    )
  for (file in envFiles) {
    val found = readSecretFromEnvFile(file, keys)
    if (isUsableSecret(found)) return found
  }
  return ""
}

android {
  namespace = "com.example"
  compileSdk = 36

  defaultConfig {
    applicationId = "com.aistudio.chartreplay.tvback"
    minSdk = 24
    targetSdk = 36
    versionCode = 1
    versionName = "1.0"
    multiDexEnabled = true

    val geminiApiKey =
      resolveBuildSecret(
          listOf("VITE_GEMINI_API_KEY", "GEMINI_API_KEY", "API_KEY", "GOOGLE_API_KEY")
        )
        .replace("\\", "\\\\")
        .replace("\"", "\\\"")
    buildConfigField("String", "GEMINI_API_KEY", "\"$geminiApiKey\"")

    testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
  }

  // Do not remove or modify these signingConfigs. They are necessary for building, installing,
  // and updating Android apps in AI Studio.
  signingConfigs {
    create("release") {
      val keystorePath = System.getenv("KEYSTORE_PATH") ?: "${rootDir}/my-upload-key.jks"
      storeFile = file(keystorePath)
      storePassword = System.getenv("STORE_PASSWORD")
      keyAlias = "upload"
      keyPassword = System.getenv("KEY_PASSWORD")
    }
    create("debugConfig") {
      storeFile = file("${rootDir}/debug.keystore")
      storePassword = "android"
      keyAlias = "androiddebugkey"
      keyPassword = "android"
    }
  }

  buildTypes {
    release {
      isCrunchPngs = false
      isMinifyEnabled = false
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
      // Do not remove or modify this signingConfig assignment. It is necessary for Android apps in
      // AI Studio.
      signingConfig = signingConfigs.getByName("release")
    }
    debug {
      // Do not remove or modify this signingConfig assignment. It is necessary for Android apps in
      // AI Studio.
      signingConfig = signingConfigs.getByName("debugConfig")
    }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  buildFeatures {
    compose = true
    buildConfig = true
  }
  testOptions { unitTests { isIncludeAndroidResources = true } }
  dependenciesInfo {
    includeInApk = false
    includeInBundle = true
  }
}

dependencies {
  implementation(platform(libs.androidx.compose.bom))
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.compose.material.icons.core)
  implementation(libs.androidx.compose.material.icons.extended)
  implementation(libs.androidx.compose.material3)
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.graphics)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.multidex)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.lifecycle.viewmodel.compose)
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.kotlinx.coroutines.core)
  testImplementation(libs.androidx.compose.ui.test.junit4)
  testImplementation(libs.androidx.core)
  testImplementation(libs.androidx.junit)
  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
  testImplementation(libs.robolectric)
  androidTestImplementation(platform(libs.androidx.compose.bom))
  androidTestImplementation(libs.androidx.compose.ui.test.junit4)
  androidTestImplementation(libs.androidx.espresso.core)
  androidTestImplementation(libs.androidx.junit)
  androidTestImplementation(libs.androidx.runner)
  debugImplementation(libs.androidx.compose.ui.test.manifest)
  debugImplementation(libs.androidx.compose.ui.tooling)
}

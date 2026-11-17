package com.example.firebase

import android.content.Context
import androidx.annotation.Keep
import com.example.R
import com.google.firebase.Firebase
import com.google.firebase.Timestamp
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.auth
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.IgnoreExtraProperties
import com.google.firebase.firestore.ServerTimestamp
import com.google.firebase.firestore.snapshots
import java.security.MessageDigest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.tasks.await
import org.json.JSONArray
import org.json.JSONObject

@Keep
@IgnoreExtraProperties
data class TraderProfile(
  val userId: String = "",
  val email: String = "",
  val name: String = "",
  val age: Long = 18L,
  @ServerTimestamp val createdAt: Timestamp? = null,
  @ServerTimestamp val updatedAt: Timestamp? = null,
)

class FxFineCloudRepository(
  private val db: FirebaseFirestore,
  private val auth: FirebaseAuth = Firebase.auth,
) {
  constructor(
    context: Context
  ) : this(
    FirebaseFirestore.getInstance(
      context.applicationContext.getString(R.string.firestore_database_id)
    ),
    Firebase.auth,
  )

  private fun requireUserId(): String {
    return auth.currentUser?.uid
      ?: throw IllegalStateException("User must be signed in with Google before accessing Firestore.")
  }

  fun normalizeEmail(email: String): String = email.trim().lowercase()

  fun emailDocKey(email: String): String {
    val norm = normalizeEmail(email)
    val bytes = MessageDigest.getInstance("SHA-256").digest(norm.toByteArray(Charsets.UTF_8))
    return bytes.take(16).joinToString("") { "%02x".format(it) }
  }

  fun observeLinkedProfiles(): Flow<List<TraderProfile>> = flow {
    val uid = requireUserId()
    val path = "users/$uid/profiles"
    emitAll(
      db.collection("users")
        .document(uid)
        .collection("profiles")
        .snapshots()
        .map { snapshot ->
          snapshot.toObjects(
            TraderProfile::class.java,
            DocumentSnapshot.ServerTimestampBehavior.ESTIMATE,
          )
        }
        .catch { error ->
          val firestoreError =
            generateSequence(error) { it.cause }
              .filterIsInstance<FirebaseFirestoreException>()
              .firstOrNull()
          if (firestoreError == null && error is CancellationException) throw error
          val exceptionToLog = firestoreError ?: (error as? Exception)
          if (exceptionToLog != null && auth.currentUser?.uid == uid) {
            handleFirestoreError(exceptionToLog, OperationType.LIST, path)
          }
          throw error
        }
    )
  }

  suspend fun fetchTraderProfile(email: String): Result<TraderProfile?> {
    val normEmail = normalizeEmail(email)
    val docKey = emailDocKey(normEmail)
    var path = "users/${auth.currentUser?.uid ?: "unauthenticated"}/profiles/$docKey"
    return try {
      val uid = requireUserId()
      path = "users/$uid/profiles/$docKey"
      val snap =
        db.collection("users").document(uid).collection("profiles").document(docKey).get().await()
      if (snap.exists()) {
        Result.success(
          snap.toObject(
            TraderProfile::class.java,
            DocumentSnapshot.ServerTimestampBehavior.ESTIMATE,
          )
        )
      } else {
        // Check root user document if email matches primary Google account
        val rootPath = "users/$uid"
        val rootSnap = db.collection("users").document(uid).get().await()
        if (rootSnap.exists()) {
          val profile =
            rootSnap.toObject(
              TraderProfile::class.java,
              DocumentSnapshot.ServerTimestampBehavior.ESTIMATE,
            )
          if (profile != null && normalizeEmail(profile.email) == normEmail) {
            return Result.success(profile)
          }
        }
        Result.success(null)
      }
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      handleFirestoreError(e, OperationType.GET, path)
      Result.failure(e)
    }
  }

  suspend fun listAllLinkedProfiles(): Result<List<TraderProfile>> {
    var path = "users/${auth.currentUser?.uid ?: "unauthenticated"}/profiles"
    return try {
      val uid = requireUserId()
      path = "users/$uid/profiles"
      val querySnap = db.collection("users").document(uid).collection("profiles").get().await()
      val list =
        querySnap.toObjects(
          TraderProfile::class.java,
          DocumentSnapshot.ServerTimestampBehavior.ESTIMATE,
        )
      Result.success(list)
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      handleFirestoreError(e, OperationType.LIST, path)
      Result.failure(e)
    }
  }

  suspend fun saveTraderProfile(email: String, name: String, age: Int): Result<Unit> {
    val normEmail = normalizeEmail(email)
    val cleanName = name.trim().take(80)
    val validAge = age.coerceIn(13, 99)
    val docKey = emailDocKey(normEmail)
    var profilePath = "users/${auth.currentUser?.uid ?: "unauthenticated"}/profiles/$docKey"
    return try {
      val uid = requireUserId()
      require(normEmail.length in 3..160 && normEmail.contains("@")) { "Invalid email" }
      require(cleanName.isNotEmpty()) { "Name required" }

      profilePath = "users/$uid/profiles/$docKey"
      val profileRef = db.collection("users").document(uid).collection("profiles").document(docKey)
      val existingProfile = profileRef.get().await()
      if (existingProfile.exists()) {
        profileRef
          .update(
            mapOf(
              "email" to normEmail,
              "name" to cleanName,
              "age" to validAge,
              "updatedAt" to FieldValue.serverTimestamp(),
            )
          )
          .await()
      } else {
        profileRef
          .set(
            mapOf(
              "userId" to uid,
              "email" to normEmail,
              "name" to cleanName,
              "age" to validAge,
              "createdAt" to FieldValue.serverTimestamp(),
              "updatedAt" to FieldValue.serverTimestamp(),
            )
          )
          .await()
      }

      // Also keep primary /users/{uid} synchronized
      val userRef = db.collection("users").document(uid)
      val existingRoot = userRef.get().await()
      if (existingRoot.exists()) {
        userRef
          .update(
            mapOf(
              "email" to normEmail,
              "name" to cleanName,
              "age" to validAge,
              "updatedAt" to FieldValue.serverTimestamp(),
            )
          )
          .await()
      } else {
        userRef
          .set(
            mapOf(
              "userId" to uid,
              "email" to normEmail,
              "name" to cleanName,
              "age" to validAge,
              "createdAt" to FieldValue.serverTimestamp(),
              "updatedAt" to FieldValue.serverTimestamp(),
            )
          )
          .await()
      }
      Result.success(Unit)
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      handleFirestoreError(e, OperationType.WRITE, profilePath)
      Result.failure(e)
    }
  }

  suspend fun saveWorkspaceSnapshot(email: String, payloadJson: String): Result<Unit> {
    val normEmail = normalizeEmail(email)
    val docKey = emailDocKey(normEmail)
    var wsPath = "users/${auth.currentUser?.uid ?: "unauthenticated"}/workspaces/$docKey"
    return try {
      val uid = requireUserId()
      wsPath = "users/$uid/workspaces/$docKey"
      val json = JSONObject(payloadJson)
      val wsRef = db.collection("users").document(uid).collection("workspaces").document(docKey)
      val existingWs = wsRef.get().await()

      val drawingsList = jsonArrayToList(json.optJSONArray("drawings") ?: JSONArray()).take(500)
      val viewportMap =
        jsonObjectToMap(json.optJSONObject("viewport") ?: JSONObject()).toMutableMap()
      val tradingMap = jsonObjectToMap(json.optJSONObject("trading") ?: JSONObject())
      val symbol = json.optString("symbol", "NO CSV LOADED").take(40)
      val fileName = json.optString("fileName", "").take(180)
      val activeTf = json.optString("activeTf", "1m").ifBlank { "1m" }.take(8)
      val schemaVersion = json.optInt("schemaVersion", 2).coerceIn(1, 10)
      val pricePrecision = json.optInt("pricePrecision", 2).coerceIn(0, 10)
      val sourceIntervalSec = json.optInt("sourceIntervalSec", 60).coerceIn(1, 604800)
      val nextDrawingSeq = json.optInt("nextDrawingSeq", 1).coerceAtLeast(1)

      val updateFields =
        mutableMapOf<String, Any>(
          "email" to normEmail,
          "schemaVersion" to schemaVersion,
          "symbol" to symbol,
          "fileName" to fileName,
          "activeTf" to activeTf,
          "pricePrecision" to pricePrecision,
          "sourceIntervalSec" to sourceIntervalSec,
          "viewport" to viewportMap,
          "drawings" to drawingsList,
          "nextDrawingSeq" to nextDrawingSeq,
          "trading" to tradingMap,
          "updatedAt" to FieldValue.serverTimestamp(),
        )
      json.optJSONObject("toolDefaults")?.let { updateFields["toolDefaults"] = jsonObjectToMap(it) }
      json.optJSONObject("settings")?.let { updateFields["settings"] = jsonObjectToMap(it) }
      json.optJSONObject("replay")?.let { updateFields["replay"] = jsonObjectToMap(it) }
      json.optJSONObject("datasetMeta")?.let { updateFields["datasetMeta"] = jsonObjectToMap(it) }

      if (existingWs.exists()) {
        wsRef.update(updateFields).await()
      } else {
        updateFields["userId"] = uid
        updateFields["createdAt"] = FieldValue.serverTimestamp()
        wsRef.set(updateFields).await()
      }
      Result.success(Unit)
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      handleFirestoreError(e, OperationType.WRITE, wsPath)
      Result.failure(e)
    }
  }

  suspend fun fetchWorkspaceSnapshot(email: String): Result<String?> {
    val normEmail = normalizeEmail(email)
    val docKey = emailDocKey(normEmail)
    var wsPath = "users/${auth.currentUser?.uid ?: "unauthenticated"}/workspaces/$docKey"
    return try {
      val uid = requireUserId()
      wsPath = "users/$uid/workspaces/$docKey"
      val snap =
        db.collection("users").document(uid).collection("workspaces").document(docKey).get().await()
      if (!snap.exists()) return Result.success(null)
      val data = snap.data ?: return Result.success(null)
      Result.success(mapToJsonObject(data).toString())
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      handleFirestoreError(e, OperationType.GET, wsPath)
      Result.failure(e)
    }
  }

  suspend fun saveDatasetSnapshot(email: String, datasetJson: String): Result<Unit> {
    val normEmail = normalizeEmail(email)
    val docKey = emailDocKey(normEmail)
    var dsPath = "users/${auth.currentUser?.uid ?: "unauthenticated"}/datasets/$docKey"
    return try {
      val uid = requireUserId()
      dsPath = "users/$uid/datasets/$docKey"
      val json = JSONObject(datasetJson)
      val rawArray = json.optJSONArray("rawCandles") ?: return Result.success(Unit)
      if (rawArray.length() > 2600) {
        return Result.success(Unit)
      }
      val candlesList = jsonArrayToList(rawArray)
      val dsRef = db.collection("users").document(uid).collection("datasets").document(docKey)
      val existingDs = dsRef.get().await()
      val fileName = json.optString("fileName", "dataset.csv").ifBlank { "dataset.csv" }.take(180)
      val symbol = json.optString("symbol", "SYMBOL").ifBlank { "SYMBOL" }.take(40)
      val pricePrecision = json.optInt("pricePrecision", 2).coerceIn(0, 10)
      val sourceIntervalSec = json.optInt("sourceIntervalSec", 60).coerceIn(1, 604800)

      if (existingDs.exists()) {
        dsRef
          .update(
            mapOf(
              "email" to normEmail,
              "fileName" to fileName,
              "symbol" to symbol,
              "pricePrecision" to pricePrecision,
              "sourceIntervalSec" to sourceIntervalSec,
              "rawCandles" to candlesList,
              "updatedAt" to FieldValue.serverTimestamp(),
            )
          )
          .await()
      } else {
        dsRef
          .set(
            mapOf(
              "userId" to uid,
              "email" to normEmail,
              "fileName" to fileName,
              "symbol" to symbol,
              "pricePrecision" to pricePrecision,
              "sourceIntervalSec" to sourceIntervalSec,
              "rawCandles" to candlesList,
              "createdAt" to FieldValue.serverTimestamp(),
              "updatedAt" to FieldValue.serverTimestamp(),
            )
          )
          .await()
      }
      Result.success(Unit)
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      handleFirestoreError(e, OperationType.WRITE, dsPath)
      Result.failure(e)
    }
  }

  suspend fun fetchDatasetSnapshot(email: String): Result<String?> {
    val normEmail = normalizeEmail(email)
    val docKey = emailDocKey(normEmail)
    var dsPath = "users/${auth.currentUser?.uid ?: "unauthenticated"}/datasets/$docKey"
    return try {
      val uid = requireUserId()
      dsPath = "users/$uid/datasets/$docKey"
      val snap =
        db.collection("users").document(uid).collection("datasets").document(docKey).get().await()
      if (!snap.exists()) return Result.success(null)
      val data = snap.data ?: return Result.success(null)
      Result.success(mapToJsonObject(data).toString())
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      handleFirestoreError(e, OperationType.GET, dsPath)
      Result.failure(e)
    }
  }

  private fun jsonObjectToMap(obj: JSONObject): Map<String, Any> {
    val map = LinkedHashMap<String, Any>()
    val keys = obj.keys()
    while (keys.hasNext()) {
      val k = keys.next()
      val v = obj.get(k)
      if (v != JSONObject.NULL) {
        map[k] = convertJsonValue(v)
      }
    }
    return map
  }

  private fun jsonArrayToList(arr: JSONArray): List<Any> {
    val list = ArrayList<Any>(arr.length())
    for (i in 0 until arr.length()) {
      val v = arr.get(i)
      if (v != JSONObject.NULL) {
        list.add(convertJsonValue(v))
      }
    }
    return list
  }

  private fun convertJsonValue(value: Any): Any =
    when (value) {
      is JSONObject -> jsonObjectToMap(value)
      is JSONArray -> jsonArrayToList(value)
      is Boolean -> value
      is Int -> value.toLong()
      is Long -> value
      is Double -> value
      is Float -> value.toDouble()
      else -> value.toString()
    }

  private fun mapToJsonObject(map: Map<String, Any?>): JSONObject {
    val obj = JSONObject()
    for ((k, v) in map) {
      obj.put(k, convertFirestoreValueToJson(v))
    }
    return obj
  }

  private fun convertFirestoreValueToJson(value: Any?): Any? =
    when (value) {
      null -> JSONObject.NULL
      is Timestamp -> value.toDate().time
      is Map<*, *> -> {
        val obj = JSONObject()
        for ((mk, mv) in value) {
          if (mk != null) obj.put(mk.toString(), convertFirestoreValueToJson(mv))
        }
        obj
      }
      is List<*> -> {
        val arr = JSONArray()
        for (item in value) {
          arr.put(convertFirestoreValueToJson(item))
        }
        arr
      }
      else -> value
    }
}

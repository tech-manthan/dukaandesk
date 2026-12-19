# SQLCipher (sqflite_sqlcipher): native code calls these classes by name, so R8 must keep them.
-keep class net.zetetic.database.** { *; }
-keep class net.sqlcipher.** { *; }
-keep class com.davidmartos96.sqflite_sqlcipher.** { *; }
